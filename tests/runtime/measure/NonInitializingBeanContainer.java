/**
 * This Source Code Form is subject to the terms of the Mozilla Public License,
 * v. 2.0. If a copy of the MPL was not distributed with this file, You can
 * obtain one at http://mozilla.org/MPL/2.0/. OpenMRS is also distributed under
 * the terms of the Healthcare Disclaimer located at http://openmrs.org/license.
 *
 * Copyright (C) OpenMRS Inc. OpenMRS is a registered trademark and the OpenMRS
 * graphic logo is a trademark of OpenMRS Inc.
 */
package org.openmrs.api.db.hibernate;

import org.hibernate.resource.beans.container.spi.BeanContainer;
import org.hibernate.resource.beans.container.spi.ContainedBean;
import org.hibernate.resource.beans.spi.BeanInstanceProducer;
import org.springframework.beans.factory.BeanFactoryUtils;
import org.springframework.beans.factory.config.ConfigurableListableBeanFactory;
import org.springframework.orm.hibernate5.SpringBeanContainer;

/**
 * Gives Hibernate access to Spring beans without initializing unrelated ones to find them.
 * <p>
 * Hibernate Search asks for each bridge by class while the session factory is still being created.
 * {@link SpringBeanContainer} answers with a lookup that initializes every
 * {@link org.springframework.beans.factory.FactoryBean} to learn its type. In OpenMRS those are the
 * services, which need the session factory. They fail on the circular reference, are discarded, and
 * are attempted again for the next bridge. With many modules this takes most of the startup time.
 * <p>
 * Here a bean that Spring does not already know by type goes straight to Hibernate's own producer,
 * which is what happened after the failed attempt. Everything else is left to Spring.
 */
class NonInitializingBeanContainer implements BeanContainer {
	
	private final ConfigurableListableBeanFactory beanFactory;
	
	private final BeanContainer springContainer;
	
	NonInitializingBeanContainer(ConfigurableListableBeanFactory beanFactory) {
		this.beanFactory = beanFactory;
		this.springContainer = new SpringBeanContainer(beanFactory);
	}
	
	@Override
	public <B> ContainedBean<B> getBean(Class<B> beanType, LifecycleOptions lifecycleOptions,
	        BeanInstanceProducer fallbackProducer) {
		if (lifecycleOptions.useJpaCompliantCreation() || isKnown(beanType)) {
			return springContainer.getBean(beanType, lifecycleOptions, fallbackProducer);
		}
		B bean = fallbackProducer.produceBeanInstance(beanType);
		return () -> bean;
	}
	
	@Override
	public <B> ContainedBean<B> getBean(String name, Class<B> beanType, LifecycleOptions lifecycleOptions,
	        BeanInstanceProducer fallbackProducer) {
		if (lifecycleOptions.useJpaCompliantCreation() || beanFactory.containsBean(name) || isKnown(beanType)) {
			return springContainer.getBean(name, beanType, lifecycleOptions, fallbackProducer);
		}
		B bean = fallbackProducer.produceBeanInstance(name, beanType);
		return () -> bean;
	}
	
	@Override
	public void stop() {
		springContainer.stop();
	}
	
	private boolean isKnown(Class<?> beanType) {
		return BeanFactoryUtils.beanNamesForTypeIncludingAncestors(beanFactory, beanType, true, false).length > 0;
	}
}
